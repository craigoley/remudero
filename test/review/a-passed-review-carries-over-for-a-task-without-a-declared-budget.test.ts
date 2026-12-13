/**
 * W1-T16860 — a passed review carries over a clean merge of main for a task that declares no budget_usd or risk.
 *
 * The sweep carries a passed review over a merge of main only when the review's recorded contract digest equals the
 * one it computes from the task record. The sweep hashes the record's declared risk and budget_usd; the review lane
 * hashed the spend cap and risk tier it fell back on when the record declared none, so the two never met.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { reviewCommand, runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { resolveMount } from "#src/lib/mounts.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readOpsCatalogSnapshotAsync, type OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { ownDiffDigestFromCompareFiles } from "#src/lib/open-prs-rest.js";
import { DEFAULT_RISK, type Task } from "#src/lib/plan.js";
import { reviewMounts } from "#src/lib/review-triage.js";
import { readLedgerLines } from "#src/lib/status.js";
import { reviewReuseVerdict } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync, UNTASKED_REVIEW_BUDGET_USD } from "#src/lib/tick-read-worker.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// Invented ops task in the shape the operator files into the ops catalog (plan/tasks.d/<id>-<slug>.yaml).
const TASK_ID = "W1-T908860";
const OPS_REPOSITORY = "craigoley/remudero-ops";
const OWNER = "craigoley", REPO = "remudero", PR = 22168;
const PR_URL = `https://github.com/${OWNER}/${REPO}/pull/${PR}`;
const BRANCH = `run-${TASK_ID}-1797182453018`;
// The sweep's fix lane caps a task with no budget_usd at its default budget (sweep.ts `defaultBudgetUsd = 100`).
const FIX_LANE_BUDGET_USD = 100;
const FIX_RUN_ID = `fix-${TASK_ID}-1797182453018`;
const COMPARE_FILES = [{ filename: "src/marker.ts", status: "modified", sha: "5d1f0c3b2a4e6f708192a3b4c5d6e7f809a1b2c3" }];
const MERGE_BASE = "8459f91ff0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5";

type Declared = { risk?: string; budget_usd?: number };

function shard(declared: Declared): string {
  return [
    `- id: ${TASK_ID}`,
    `  title: "A marker fixture task whose record ${declared.budget_usd === undefined ? "declares no budget" : "declares a budget"}"`,
    "  repo: remudero",
    "  depends_on: []",
    "  priority: 0.2",
    "  type: implement",
    "  verify: auto",
    "  principles: {tdd: strict}",
    ...(declared.risk === undefined ? [] : [`  risk: ${declared.risk} # one marker line in src/marker.ts`]),
    ...(declared.budget_usd === undefined ? [] : [`  budget_usd: ${declared.budget_usd}`]),
    '  origin: "operator-session#fixture"',
    "  files:",
    "    - src/marker.ts",
    "  status: queued",
    "  attempts: 0",
    "  acceptance:",
    '    - claim: "the marker module writes the ready marker"',
    '      proof: "grep: READY in src/marker.ts"',
    "  design: |",
    "    Write the ready marker in src/marker.ts.",
    "  note: |",
    "    Invented fixture record.",
    "",
  ].join("\n");
}

/** The ops repository's GitHub API at one pinned commit: plan/tasks.yaml plus one shard under plan/tasks.d/. */
function opsApi(declared: Declared): OpsCatalogApi {
  const hash = (text: string) => createHash("sha1").update(text).digest("hex");
  const monolith = "[]\n", record = shard(declared);
  const blobOf = (text: string) => hash(`blob ${Buffer.byteLength(text)}\0${text}`);
  const blobs = new Map([[blobOf(monolith), monolith], [blobOf(record), record]]);
  const commit = hash(`commit ${record}`), root = hash(`root ${record}`), plan = hash(`plan ${record}`), shards = hash(`shards ${record}`);
  const base = `repos/${OPS_REPOSITORY}`;
  return async path => {
    if (path === base) return { id: 4242, full_name: OPS_REPOSITORY, default_branch: "main" };
    if (path === `${base}/git/ref/heads/main`) return { object: { type: "commit", sha: commit } };
    if (path === `${base}/git/commits/${commit}`) return { sha: commit, tree: { sha: root } };
    if (path === `${base}/git/trees/${root}`) return { sha: root, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] };
    if (path === `${base}/git/trees/${plan}`) return { sha: plan, truncated: false, tree: [
      { path: "tasks.yaml", sha: blobOf(monolith), type: "blob", mode: "100644" },
      { path: "tasks.d", sha: shards, type: "tree", mode: "040000" }] };
    if (path === `${base}/git/trees/${shards}`) return { sha: shards, truncated: false, tree: [
      { path: `${TASK_ID}-a-marker-fixture.yaml`, sha: blobOf(record), type: "blob", mode: "100644" }] };
    const blob = path.startsWith(`${base}/git/blobs/`) ? blobs.get(path.slice(`${base}/git/blobs/`.length)) : undefined;
    assert.ok(blob !== undefined, `unexpected ops catalog read: ${path}`);
    return { sha: path.split("/").at(-1), encoding: "base64", size: Buffer.byteLength(blob), content: Buffer.from(blob).toString("base64") };
  };
}

const cleanups: Array<() => void> = [];
after(() => { for (const cleanup of cleanups.reverse()) cleanup(); });

function workspace(kind: string) {
  const root = mkdtempSync(join(tmpdir(), `rmd-t16860-${kind}-`));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "repos"));
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "state", "plan-destination.json"), JSON.stringify({ repository: OPS_REPOSITORY, kinds: [] }));
  const scope = { after: (fn: () => void) => { cleanups.push(fn); } };
  const subject = originWithClone(join(root, "repos", REPO), { scope: scope as never, seed: {
    "plan/tasks.yaml": "[]\n", "src/marker.ts": "READY\n",
  } }).clone;
  return { root, subject, head: subject.git("rev-parse", "HEAD"), ledgerPath: join(root, "state", "ledger.ndjson") };
}

/** What the binding reviewer ran with: its spend cap, the task risk it was handed and the mount that risk tier resolved. */
interface Spent { maxBudgetUsd?: number; model?: string; effort?: string; risk?: unknown; mount?: unknown }

function reviewerFake(spent: Spent) {
  return async (args: SpawnWorkerArgs): Promise<WorkerResult> => {
    // The binding reviewer is the first spawn; a sampled shadow judge may follow it with its own fixed cap.
    if (spent.maxBudgetUsd === undefined) Object.assign(spent, { maxBudgetUsd: args.maxBudgetUsd, model: args.model, effort: args.effort });
    return { sessionId: "t16860-reviewer", text: "REVIEW_VERDICT 1: PASS", blocks: [], stderr: "", exit: { kind: "exit", code: 0 },
      costUsd: 0, numTurns: 1, permissionDenials: [], childEnvKeys: [], model: args.model ?? "sonnet", effort: args.effort ?? "medium",
      provider: "claude", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
      qualitySuspect: false, subtype: "success", isError: false, apiError: false } as unknown as WorkerResult;
  };
}

function hostFor(ws: ReturnType<typeof workspace>): ReviewCommandHost {
  return {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    reviewWorktreeAsync: { fetch: () => {} }, acceptedReviewAttemptId: () => undefined, liveWorkerRunIds: new Set<string>(),
    reviewWorkerLockId: (runId: string) => runId,
    reviewSubjectGit: (_dir: string, args: string[]) => args[0] === "config" ? `https://github.com/${OWNER}/${REPO}.git` : ws.subject.git(...args),
    readHeadShaRest: () => ws.head, reviewPostedDescription: () => "fixture status description", reviewerClockBoundMs: () => 60_000,
  } as unknown as ReviewCommandHost;
}

const REUSE_FACTS = () => ({ ownDiffDigest: ownDiffDigestFromCompareFiles(COMPARE_FILES), mergeBaseSha: MERGE_BASE });

function withGhShim<T>(ws: ReturnType<typeof workspace>, body: () => Promise<T>): Promise<T> {
  const view = { number: PR, state: "open", merged: false, html_url: PR_URL, body: `Remudero-Task: ${TASK_ID}`,
    head: { ref: BRANCH, sha: ws.head }, updated_at: new Date().toISOString() };
  const shim = ghShim([
    { when: "/statuses?", stdout: "[[]]" },
    { when: "pr diff", stdout: "diff --git a/src/marker.ts b/src/marker.ts\n--- /dev/null\n+++ b/src/marker.ts\n@@ -0,0 +1 @@\n+READY\n" },
    { when: `pulls/${PR}`, stdout: JSON.stringify(view) },
    { when: "api", stdout: "{}" },
  ]);
  cleanups.push(() => { rmSync(shim.dir, { recursive: true, force: true }); });
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath ?? ""}`;
  return body().finally(() => { process.env.PATH = oldPath; });
}

/** The contract digest the passed review recorded for this head (a re-appended row repeats the same one). */
function postedDigest(ledgerPath: string, head: string): string {
  const rows = readLedgerLines(ledgerPath);
  const digests = new Set(rows.filter(row => row.step === "review.posted" && row.state === "success" && row.head_sha === head)
    .map(row => row.review_contract_digest));
  assert.equal(digests.size, 1, `the head passed review with one contract digest; steps: ${rows.map(row => row.step).join(",")}`);
  const [digest] = digests;
  assert.match(String(digest), /^contract-v1:[0-9a-f]{64}$/);
  return digest as string;
}

/** The ordinary review lane: the real `rmd review` of the head, semantic, reading the record from the ops catalog. */
async function laneReview(declared: Declared) {
  const ws = workspace("lane");
  const spent: Spent = {};
  const view = { number: PR, state: "open", merged: false, html_url: PR_URL, body: `Remudero-Task: ${TASK_ID}`,
    head: { ref: BRANCH, sha: ws.head }, updated_at: new Date().toISOString() };
  const host = hostFor(ws);
  const code = await withGhShim(ws, () => reviewCommand(host, String(PR), ["--repo", `${OWNER}/${REPO}`], {
    loadConfig: () => ({ root: ws.root, installRoot: REPO_ROOT, claudeBin: "/bin/true", enabledProviders: ["claude"] }) as Config,
    executionMode: "semantic",
    // The controller's own checkout is not the subject: the subject is its clone under the instance's repos/ folder.
    resolveOwnerRepo: () => ({ owner: OWNER, repo: "remudero-controller" }), fetchView: () => view,
    fetchHead: () => {}, taskLookup: { api: opsApi(declared) },
    materialize: () => ({ worktreePath: ws.subject.dir }) as never,
    withMaterialized: async (_path, _repo, body) => body(), buildBaseProof: async () => undefined as never,
    reviewerCodeFreshness: () => ({ status: "unreadable", reason: "fixture has no deployment identity" }),
    readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
    runReview: async args => {
      spent.risk = args.task.risk;
      spent.mount = args.reviewerMount;
      return runReview(host, { ...args, reviewerCodeFreshness: undefined,
        reviewerSpawnWorker: reviewerFake(spent), readReviewReuseFacts: REUSE_FACTS, disarm: () => "not-armed", arm: () => "ledger-refused" });
    },
  }));
  assert.equal(code, 0, `the head passes review; steps: ${readLedgerLines(ws.ledgerPath).map(row => row.step).join(",")}`);
  return { digest: postedDigest(ws.ledgerPath, ws.head), ledgerPath: ws.ledgerPath, head: ws.head, spent,
    rows: readLedgerLines(ws.ledgerPath) };
}

/** The sweep's fix-round review: runReview with the plan record as the task and the fix lane's budget as the cap. */
async function fixRoundReview(declared: Declared) {
  const ws = workspace("fix");
  const spent: Spent = {};
  const snapshot = await readOpsCatalogSnapshotAsync({ repository: OPS_REPOSITORY }, opsApi(declared));
  assert.equal(snapshot.outcome, "ok");
  const task = snapshot.plan!.byId.get(TASK_ID) as Task;
  assert.ok(task, "the ops catalog holds the record");
  const { sourcePath: _ops, ...reviewTask } = task;
  const mount = resolveMount(reviewMounts(REPO_ROOT, REPO_ROOT), "reviewer", task.risk as string);
  const host = hostFor(ws);
  const settingsFile = join(ws.root, "reviewer-settings.json");
  writeFileSync(settingsFile, "{}");
  await withGhShim(ws, () => runReview(host, {
    owner: OWNER, repo: REPO, prUrl: PR_URL, headRefName: BRANCH, task: reviewTask, report: `Remudero-Task: ${TASK_ID}`,
    settingsFile, config: { root: ws.root, installRoot: REPO_ROOT, claudeBin: "/bin/true", enabledProviders: ["claude"] } as Config,
    budgetUsd: task.budget_usd ?? FIX_LANE_BUDGET_USD, say: () => {}, account: (r: WorkerResult) => r,
    log: (step: string, extra?: Record<string, unknown>) => appendLedger(ws.ledgerPath, { run_id: FIX_RUN_ID, task_id: TASK_ID, step, ...extra }),
    // As buildRequiredFixReviewRunner hands the rung's review on: semantic, with the rung's run id.
    runId: FIX_RUN_ID, requireSemanticReview: true, spawnReviewer: true, reviewerMount: mount, headCheckoutDir: ws.subject.dir, ledgerPath: ws.ledgerPath,
    reviewerSpawnWorker: reviewerFake(spent), readReviewReuseFacts: REUSE_FACTS,
    readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
    disarm: () => "not-armed", arm: () => "ledger-refused",
  }));
  return { digest: postedDigest(ws.ledgerPath, ws.head), spent };
}

/** The sweep's side: the real open-PR read after a clean merge of main moved the head, over the same ops catalog. */
async function sweepView(declared: Declared, ledgerPath: string) {
  const now = Date.now();
  const merged = "5e3b8c1d9f2a4e6b7c0d1e2f3a4b5c6d7e8f9a0b";
  const fetch = (args: string[]): unknown => {
    const path = args[args.length - 1]!;
    if (path.includes("pulls?state=open")) return [{
      number: PR, html_url: PR_URL, head: { ref: BRANCH, sha: merged }, body: `Remudero-Task: ${TASK_ID}\n`, auto_merge: null,
      state: "open", created_at: new Date(now - 7_200_000).toISOString(), updated_at: new Date(now - 30_000).toISOString(),
    }];
    if (path.includes("check-runs")) return { check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] };
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.includes(`/pulls/${PR}/files`)) return COMPARE_FILES;
    if (path.endsWith(`/pulls/${PR}`)) return { mergeable: true, mergeable_state: "clean" };
    if (path.includes("/compare/")) return { merge_base_commit: { sha: MERGE_BASE }, files: COMPARE_FILES };
    if (path.includes("/git/ref/heads/main")) return { object: { sha: "02edc5ffbfd0c04b4e87662b92a5f814f45e9bc4" } };
    assert.fail(`unexpected GitHub read: ${path}`);
  };
  const [view] = await buildOpenPrViewsAsync(OWNER, REPO, ledgerPath, {
    fetchAsync: async (args: string[]) => fetch(args),
    requiredContexts: () => ["ci"], readCiGateRequired: () => ["ci"], fetchCiFailureEvidence: () => [],
    readMainPlan: () => ({ tasks: [], byId: new Map() }),
    readOpsCatalog: () => readOpsCatalogSnapshotAsync({ repository: OPS_REPOSITORY }, opsApi(declared)),
  } as never);
  assert.ok(view, "the sweep reads the open pull request");
  assert.equal(view.reviewOrphanedByPush, true, "the merge of main left the passed review behind the head");
  return view;
}

test("W1-T16860 criterion 1: an ops task with no budget_usd records the contract digest the sweep computes, so its passed review carries over", async () => {
  const declared = { risk: "medium" };
  const lane = await laneReview(declared);
  const view = await sweepView(declared, lane.ledgerPath);
  assert.equal(view.reviewedContractDigest, lane.digest, "the sweep reads the digest the review recorded");
  assert.equal(view.currentContractDigest, lane.digest, "the review's contract is the record's, as the sweep hashes it");
  assert.deepEqual(reviewReuseVerdict(view), { kind: "reuse", judgedHeadSha: lane.head });
});

test("W1-T16860 criterion 2: the fix-round review records the same digest, and so does a record with no risk", async () => {
  for (const declared of [{ risk: "medium" }, { budget_usd: 25 }, {}] as Declared[]) {
    const lane = await laneReview(declared);
    const view = await sweepView(declared, lane.ledgerPath);
    const fix = await fixRoundReview(declared);
    assert.equal(lane.digest, view.currentContractDigest, `lane vs sweep, ${JSON.stringify(declared)}`);
    assert.equal(fix.digest, view.currentContractDigest, `fix round vs sweep, ${JSON.stringify(declared)}`);
    assert.equal(reviewReuseVerdict(view).kind, "reuse", JSON.stringify(declared));
  }
});

test("W1-T16860 criterion 3: invariant:spend-cap-unchanged — the reviewer's spend cap and risk tier, and a fully declared record's digest", async () => {
  const mounts = reviewMounts(REPO_ROOT, REPO_ROOT);
  const cases: Array<{ declared: Declared; laneCap: number; fixCap: number; risk: string }> = [
    { declared: { risk: "medium" }, laneCap: UNTASKED_REVIEW_BUDGET_USD, fixCap: FIX_LANE_BUDGET_USD, risk: "medium" },
    { declared: { budget_usd: 25 }, laneCap: 25, fixCap: 25, risk: DEFAULT_RISK },
    { declared: {}, laneCap: UNTASKED_REVIEW_BUDGET_USD, fixCap: FIX_LANE_BUDGET_USD, risk: DEFAULT_RISK },
    { declared: { risk: "high", budget_usd: 25 }, laneCap: 25, fixCap: 25, risk: "high" },
  ];
  for (const { declared, laneCap, fixCap, risk } of cases) {
    const label = JSON.stringify(declared);
    const lane = await laneReview(declared);
    const expected = resolveMount(mounts, "reviewer", risk);
    assert.equal(lane.spent.maxBudgetUsd, laneCap, `lane spend cap, ${label}`);
    assert.equal(lane.spent.risk, risk, `lane risk tier, ${label}`);
    assert.deepEqual(lane.spent.mount, expected, `lane reviewer mount, ${label}`);
    assert.deepEqual([lane.spent.model, lane.spent.effort], [expected.model, expected.effort], `lane reviewer spawn, ${label}`);
    const mode = lane.rows.find(row => row.step === "review.semantic_mode");
    assert.deepEqual([mode?.task_risk, mode?.hard_cap_usd], [risk, laneCap], `review.semantic_mode, ${label}`);
    const fix = await fixRoundReview(declared);
    assert.equal(fix.spent.maxBudgetUsd, fixCap, `fix-round spend cap, ${label}`);
  }
  // A record that declares both keeps the digest it has always recorded: the declared values, hashed as the sweep does.
  const both = { risk: "high", budget_usd: 25 };
  const lane = await laneReview(both);
  const view = await sweepView(both, lane.ledgerPath);
  assert.equal(lane.digest, view.currentContractDigest);
  assert.equal((await fixRoundReview(both)).digest, view.currentContractDigest);
});
